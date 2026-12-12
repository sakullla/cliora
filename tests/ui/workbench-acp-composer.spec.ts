import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';

test('floating composer sends on Enter, inserts newline on Shift+Enter, preserves draft on failure and across switches', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', directory: 'C:/work', info: { title: '会话一', updatedAt: null, usage: null } }),
      snapshot({ id: 'a2', directory: 'C:/work', info: { title: '会话二', updatedAt: null, usage: null } }),
    ],
  });
  await openWorkbench(page);

  const inputA1 = page.locator('[data-acp-body="a1"] [data-acp-input-wrap] textarea');
  const inputA2 = page.locator('[data-acp-body="a2"] [data-acp-input-wrap] textarea');
  await expect(inputA1).toBeVisible();

  // Shift+Enter inserts newline without sending.
  await inputA1.fill('第一行');
  await inputA1.press('Shift+Enter');
  await inputA1.type('第二行');
  await expect(inputA1).toHaveValue('第一行\n第二行');
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);

  // Draft persists when switching away and back.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  await expect(inputA2).toHaveValue('');
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(inputA1).toHaveValue('第一行\n第二行');

  // Failed send keeps the draft intact and reports error without losing the user's text.
  await page.evaluate(() => { (window as any).__acpTest.failPrompt = '发送通道暂时不可用'; });
  await inputA1.press('Enter');
  await expect(page.locator('[data-acp-body="a1"] [role="alert"]').first()).toContainText('发送通道暂时不可用');
  await expect(inputA1).toHaveValue('第一行\n第二行');

  // Succeeding send clears draft and delivers exact text.
  await page.evaluate(() => { (window as any).__acpTest.failPrompt = null; });
  await inputA1.press('Enter');
  await expect(inputA1).toHaveValue('');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([['a1', '第一行\n第二行']]);
});

test('long paste folds into a numbered chip, expands cleanly, and composes byte-for-byte on send', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1' })] });
  await openWorkbench(page);

  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.click();
  const longText = Array.from({ length: 24 }, (_, i) => `line-${i + 1}: payload`).join('\n');

  await input.evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, longText);

  const expandBtn = page.locator('[data-acp-text-expand="1"]');
  await expect(expandBtn).toBeVisible();
  await expect(input).toHaveValue(/\[粘贴文本 1/);

  // Sending reconstructs the exact original text.
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts.at(-1)?.[1])).toBe(longText);
});

test('pasting an image attaches it to the composer bar and sends it with the prompt', async ({ page }) => {
  const conv = snapshot({
    id: 'a1',
    agent: {
      protocolVersion: 1,
      agentInfo: null,
      promptCapabilities: { image: true, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false },
      loadSession: false,
      authMethods: [],
      systemPrompt: { append: false, override: false },
      logout: false,
    },
  });
  await installAcpMock(page, { conversations: [conv] });
  await openWorkbench(page);

  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.click();
  await input.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'clip.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG_1X1_BASE64);

  await expect(page.locator('[data-acp-context-bar]')).toBeVisible();
  await input.type('请查看这张截图');
  await input.press('Enter');

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.attachments.length)).toBe(1);
  const sentAttachments = await page.evaluate(() => (window as any).__acpTest.attachments[0][1]);
  expect(sentAttachments[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
});

test('single-column @ mention menu lists workspace files without dual-pane preview or inputBackdrop and retries on error', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', directory: 'C:/work' })],
    files: ['src/app.tsx', 'src/cache.ts', 'README.md'],
  });
  await openWorkbench(page);

  const input = page.locator('[data-acp-input-wrap] textarea');
  // Legacy inputBackdrop and dual-pane preview are removed.
  await expect(page.locator('[data-acp-input-backdrop]')).toHaveCount(0);

  await input.click();
  await input.type('@cache');
  const menu = page.locator('[data-acp-menu="files"]');
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('src/cache.ts');
  await expect(menu.locator('[data-acp-mention-preview]')).toHaveCount(0);

  await input.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(input).toHaveValue(/@src\/cache\.ts/);

  // File-list failure shows retry button and recovers when retried.
  await page.evaluate(() => { (window as any).__acpTest.failFiles = '工作区扫描超时'; });
  await input.fill('@');
  await expect(page.locator('[data-acp-files-retry]')).toBeVisible();
  await page.evaluate(() => { (window as any).__acpTest.failFiles = null; });
  await page.locator('[data-acp-files-retry]').click();
  await expect(page.locator('[data-acp-menu="files"]')).toContainText('README.md');
});

test('slash command menu filters declared commands and inserts selected command', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        commands: [
          { name: 'compact', description: '压缩当前对话上下文', inputHint: null },
          { name: 'review', description: '审查当前改动', inputHint: '<scope>' },
        ],
      }),
    ],
  });
  await openWorkbench(page);

  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.fill('/rev');
  const menu = page.locator('[data-acp-menu="commands"]');
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('/review');
  await expect(menu).not.toContainText('/compact');

  await input.press('Enter');
  await expect(input).toHaveValue('/review ');

  // Unknown command shows empty state.
  await input.fill('/nonexistent_cmd');
  await expect(page.locator('[data-acp-commands-empty]')).toBeVisible();
});

test('PromptPicker inserts template and preserves {{cliora-secret:...}} placeholder boundaries', async ({ page }) => {
  const secretPlaceholder = '{{cliora-secret:11111111-2222-4333-8444-555555555555}}';
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1' })],
    promptFixtures: [
      {
        id: 'pr-1',
        title: '带密钥部署检查',
        body: `请使用令牌 ${secretPlaceholder} 验证发布环境`,
        tags: ['deploy'],
      },
    ],
  });
  await openWorkbench(page);

  // Open + context menu and launch PromptPicker.
  await page.locator('[data-acp-add-context]').click();
  const contextMenu = page.locator('[data-acp-context-menu]');
  await expect(contextMenu).toBeVisible();
  await contextMenu.getByRole('menuitem', { name: /提示词|Prompt/i }).click();

  const picker = page.getByRole('dialog');
  await expect(picker).toBeVisible();
  await picker.locator('[data-prompt-pick]').filter({ hasText: '带密钥部署检查' }).dblclick();

  const input = page.locator('[data-acp-input-wrap] textarea');
  await expect(input).toHaveValue(new RegExp(secretPlaceholder.replace(/[{}]/g, '\\$&')));
});

test('core controls update mode, model, auto-approve, and context usage ring opens /compact & summary actions', async ({ page }) => {
  const conv = snapshot({
    id: 'a1',
    commands: [{ name: 'compact', description: '压缩上下文', inputHint: null }],
    info: { title: '配置与用量', updatedAt: null, usage: { used: 170_000, size: 200_000, cost: { amount: 0.42, currency: 'USD' } } },
    autoApprove: false,
    autoApproveToggle: true,
    config: {
      modes: {
        currentModeId: 'code',
        availableModes: [
          { id: 'code', name: '编码模式', description: '' },
          { id: 'plan', name: '规划模式', description: '' },
        ],
      },
      options: [],
      models: {
        currentModelId: 'gpt-5',
        availableModels: [
          { modelId: 'gpt-5', name: 'GPT-5', description: null },
          { modelId: 'gpt-5-mini', name: 'GPT-5 Mini', description: null },
        ],
      },
    },
    timeline: [agentMessage('m1', 'Current context summary.')],
  });
  await installAcpMock(page, { conversations: [conv] });
  await openWorkbench(page);

  // Removed legacy telemetry rate meter and standalone AcpContextNotice.
  await expect(page.locator('[data-acp-rate]')).toHaveCount(0);
  await expect(page.locator('[data-acp-context-notice]')).toHaveCount(0);

  // Toggle auto-approve directly from core controls.
  const autoPill = page.locator('[data-acp-auto-approve-pill]');
  await expect(autoPill).toBeVisible();
  await autoPill.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.autoApproveChanges)).toContainEqual(['a1', true]);

  // Switch mode and model via composer settings.
  const modeControl = page.locator('[data-acp-settings] [data-setting="mode"]');
  await modeControl.click();
  await page.getByRole('option', { name: '规划模式' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.modes)).toEqual([['a1', 'plan']]);

  const modelControl = page.locator('[data-acp-settings] [data-setting^="config:"]');
  await modelControl.click();
  await page.getByRole('option', { name: 'GPT-5 Mini' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.configs.length)).toBeGreaterThan(0);

  // Compact context usage ring shows high level (85%) and opens popover with /compact and summary.
  const ring = page.locator('[data-acp-context-ring]');
  await expect(ring).toHaveAttribute('data-level', 'high');
  await expect(ring).toContainText('85%');
  await page.locator('[data-acp-context-trigger]').click();
  const popover = page.locator('[data-acp-context-popover]');
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('0.42');
  await expect(popover.locator('[data-acp-context-summary]')).toBeVisible();
  await popover.locator('[data-acp-context-compact]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts.at(-1))).toEqual(['a1', '/compact']);
});

test('running turn supports queueing follow-ups, Stop, and 6-second Force-Stop escalation', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'running',
        timeline: [{ kind: 'message', id: 'u1', role: 'user', text: '执行长任务', truncated: false, turnId: 'turn-1', subagent: null }],
      }),
    ],
  });
  await openWorkbench(page);

  // While running, submitting queues the message in the composer queue.
  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.fill('下一条跟进任务');
  await input.press('Enter');
  await expect(page.locator('[data-acp-queue]')).toContainText('下一条跟进任务');

  // Clicking Stop calls acp_cancel.
  const stopBtn = page.locator('[data-acp-actions] button').filter({ hasText: /停止/ }).first();
  await expect(stopBtn).toBeVisible();
  await stopBtn.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.cancels)).toEqual(['a1']);

  // After 6 seconds in stopping state, Force-Stop becomes available and invokes acp_force_stop.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', { state: 'stopping', stoppingSince: Date.now() - 7000, seq: 3 });
  });
  await page.clock.fastForward(6500);

  const forceBtn = page.locator('[data-acp-actions] button[data-variant="force-stop"]');
  await expect(forceBtn).toBeVisible();
  await forceBtn.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.forceStops)).toEqual(['a1']);
});
