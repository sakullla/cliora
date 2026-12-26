import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { draftCaretSettled } from './loadApp';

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

test('delivery verification stays inline and preserves a later draft until an explicit unlock', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 820 });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1' })] });
  await openWorkbench(page);
  await page.evaluate(() => {
    const host = (window as any).__TAURI_INTERNALS__;
    const invoke = host.invoke.bind(host);
    let failRead = true;
    host.invoke = (command: string, args: unknown) => {
      if (command === 'acp_session' && failRead) {
        failRead = false;
        return Promise.reject({ message: 'timeout' });
      }
      return invoke(command, args);
    };
    (window as any).__acpTest.failPrompt = 'RPC timeout';
  });
  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.fill('pending prompt');
  await input.press('Enter');
  const check = page.locator('[data-acp-delivery-check]');
  await expect(check).toContainText('pending prompt');
  await page.evaluate(() => { (window as any).__acpTest.failPrompt = null; });
  await input.fill('later draft');
  await input.press('Enter');
  await check.getByRole('button', { name: '核对发送结果' }).click();
  await expect(check.getByRole('alert')).toContainText('请重试核对');
  await expect(check.locator('[data-acp-delivery-release]')).toHaveCount(0);
  await check.getByRole('button', { name: '核对发送结果' }).click();
  await check.locator('[data-acp-delivery-release]').click();
  await expect(input).toHaveValue('later draft');
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([['a1', 'later draft']]);
});

test('delivery verification isolates an image and Git context from a later draft and locates the composed message', async ({ page }) => {
  const agent = snapshot({ id: 'template' }).agent;
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', agent: { ...agent, promptCapabilities: { image: true } } })],
    worktreeChanges: { available: true, branch: 'feature/check', files: [
      { path: 'src/file.ts', change: 'modify', added: 3, removed: 1, untracked: false },
    ] },
  });
  await openWorkbench(page);
  await page.evaluate(() => {
    const host = (window as any).__TAURI_INTERNALS__;
    const invoke = host.invoke.bind(host);
    let first = true;
    host.invoke = (command: string, args: any) => {
      if (command === 'acp_prompt' && first) {
        first = false;
        (window as any).__acpSessionState('a1', { seq: 2, timeline: [{
          kind: 'message', id: 'received', role: 'user', text: args.text, turnId: 't1', subagent: null,
        }] });
        return Promise.reject({ message: 'RPC timeout' });
      }
      return invoke(command, args);
    };
  });
  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.fill('@git');
  await page.locator('[data-mention-path="git:summary"]').click();
  await input.evaluate((el, b64) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'clip.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG_1X1_BASE64);
  await expect(page.locator('[data-acp-context-bar]')).toContainText('clip.png');
  const original = 'full message '.repeat(18) + 'outside summary';
  await draftCaretSettled(page);
  await input.fill(original);
  await input.press('Enter');
  const check = page.locator('[data-acp-delivery-check]');
  await check.locator('summary').click();
  await expect(check.locator('details')).toContainText('outside summary');
  await expect(check.locator('details')).toContainText('src/file.ts');
  await expect(check.locator('details')).toContainText('clip.png');
  await input.fill('new draft');
  await check.getByRole('button', { name: '核对发送结果' }).click();
  await expect(check.locator('button')).toHaveCount(3);
  await check.locator('[data-acp-delivery-release]').click();
  const copies = page.locator('[data-acp-delivery-copies]');
  await expect(copies.getByRole('button', { name: '恢复到输入框' })).toBeDisabled();
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([['a1', 'new draft']]);
  expect(await page.evaluate(() => (window as any).__acpTest.attachments)).toEqual([['a1', []]]);
  await copies.getByRole('button', { name: '恢复到输入框' }).click();
  await expect(input).toHaveValue(original);
  await expect(page.locator('[data-acp-context-bar]')).toContainText('clip.png');
});

test('composer clears draft immediately while acp_prompt is in flight and rolls back if it later fails', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', directory: 'C:/work', info: { title: '会话一', updatedAt: null, usage: null } })],
  });
  await openWorkbench(page);

  const input = page.locator('[data-acp-body="a1"] [data-acp-input-wrap] textarea');
  await expect(input).toBeVisible();

  // Hold acp_prompt open to simulate backend emitting user bubble + running state
  // while checkpoint capture / wire write is still finishing.
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const origInvoke = internals.invoke.bind(internals);
    (window as any).__promptHold = null;
    internals.invoke = async (command: string, args: Record<string, unknown> = {}) => {
      if (command === 'acp_prompt') {
        (window as any).__acpSessionState(args.sessionId, {
          state: 'running',
          timeline: [{ kind: 'message', id: 'u-1', role: 'user', text: String(args.text ?? ''), truncated: false, turnId: 'turn-1', attachments: [] }],
        });
        return await new Promise<void>((resolve, reject) => {
          (window as any).__promptHold = { resolve, reject };
        });
      }
      return origInvoke(command, args);
    };
  });

  await input.fill('拉取下最新代码');
  await input.press('Enter');

  // Even before acp_prompt resolves, the input must already be cleared (no ghost text
  // next to 加入队列 / 正在输出).
  await expect(input).toHaveValue('');
  await expect(page.locator('[data-acp-body="a1"] [data-acp-enqueue]')).toHaveCount(0);

  // If the in-flight send later fails and the user hasn't typed anything new, restore the draft.
  await page.evaluate(() => {
    (window as any).__promptHold.reject(new Error('模拟发送失败'));
  });
  await expect(page.locator('[data-acp-body="a1"] [role="alert"]').first()).toContainText('模拟发送失败');
  await expect(input).toHaveValue('拉取下最新代码');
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
  await draftCaretSettled(page);
  await input.fill('@');
  await expect(page.locator('[data-acp-files-retry]')).toBeVisible();
  await page.evaluate(() => { (window as any).__acpTest.failFiles = null; });
  await page.locator('[data-acp-files-retry]').click();
  await expect(page.locator('[data-acp-menu="files"]')).toContainText('README.md');
});

test('empty chat offers only available shortcuts, copies the full directory and keeps the input at the bottom', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const directory = `C:/work/${'nested-projects/'.repeat(12)}desktop`;
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (value: string) => { (window as any).__copiedPath = value; } },
  }));
  const services = { kind: 'local', fs: true, terminal: true, files: false, reason: null };
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', directory, services })] });
  await openWorkbench(page);
  const empty = page.locator('[data-acp-empty]');
  const input = page.locator('[data-acp-input-wrap] textarea');
  const mention = empty.locator('[data-acp-empty-trigger="mention"]');
  const slash = empty.locator('[data-acp-empty-trigger="slash"]');
  const path = empty.getByRole('button', { name: /复制工作目录路径/ });
  await expect(input).toHaveAttribute('placeholder', '输入消息');
  await expect(input).toHaveAccessibleDescription('输入消息');
  await expect(mention).toHaveCount(0);
  await expect(slash).toHaveCount(0);
  await expect(path).toHaveAttribute('title', directory);
  const start = (await input.boundingBox())!.y;
  await path.click();
  await expect.poll(() => page.evaluate(() => (window as any).__copiedPath)).toBe(directory);
  expect(await empty.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);

  await page.evaluate((local) => (window as any).__acpSessionState('a1', {
    services: { ...local, files: true },
    commands: [{ name: 'review', description: '审查改动', inputHint: null }],
    seq: 2,
  }), services);
  await expect(input).toHaveAccessibleDescription('输入消息，/ 使用命令、@ 引用文件');
  await expect(mention).toBeInViewport({ ratio: 1 });
  await expect(slash).toBeInViewport({ ratio: 1 });
  await mention.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('@');
  await expect(page.locator('[data-acp-menu="files"]')).toBeVisible();
  await input.press('Escape');
  await input.fill('');
  await slash.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('/');
  await expect(page.locator('[data-acp-menu="commands"]')).toContainText('/review');
  await input.press('Escape');
  expect(Math.abs((await input.boundingBox())!.y - start)).toBeLessThanOrEqual(1);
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
  await draftCaretSettled(page);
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

  // When idle, zero inline rate badge is shown and standalone AcpContextNotice stays removed.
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

  // Compact context usage ring shows high level (85%) with no native title tooltip and opens popover with remaining tokens, /compact and summary.
  const ring = page.locator('[data-acp-context-ring]');
  const trigger = page.locator('[data-acp-context-trigger]');
  await expect(ring).toHaveAttribute('data-level', 'high');
  await expect(ring).toContainText('85%');
  await expect(trigger).not.toHaveAttribute('title', /.*/);
  await trigger.click();
  const popover = page.locator('[data-acp-context-popover]');
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('30,000');
  await expect(popover).toContainText('0.42');
  await expect(popover.locator('[data-acp-context-summary]')).toBeVisible();
  await popover.locator('[data-acp-context-compact]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts.at(-1))).toEqual(['a1', '/compact']);
});

test('context ring opens on hover with grace bridge, supports click-to-pin, Esc, outside-click, and removes native title tooltip', async ({ page }) => {
  const conv = snapshot({
    id: 'a1',
    commands: [{ name: 'compact', description: '压缩上下文', inputHint: null }],
    info: { title: '上下文悬浮', updatedAt: null, usage: { used: 84_000, size: 200_000, cost: { amount: 0.18, currency: 'USD' } } },
    timeline: [agentMessage('m1', 'Context hover check.')],
  });
  await installAcpMock(page, { conversations: [conv] });
  await openWorkbench(page);

  const trigger = page.locator('[data-acp-context-trigger]');
  const popover = page.locator('[data-acp-context-popover]');
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText('42%');
  await expect(trigger).not.toHaveAttribute('title', /.*/);

  // Hover opens the custom detail popover automatically with exact used/size/remaining/cost.
  await trigger.hover();
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('84,000');
  await expect(popover).toContainText('200,000');
  await expect(popover.locator('[data-acp-context-remaining]')).toContainText('116,000');
  await expect(popover.locator('[data-acp-context-cost]')).toContainText('0.18');
  const draft = page.locator('[data-acp-input-wrap] textarea');
  const box = (await popover.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual((await draft.boundingBox())!.y);

  // Moving pointer from trigger into the popover keeps it open so /compact is directly clickable.
  const compactBtn = popover.locator('[data-acp-context-compact]');
  await compactBtn.hover();
  await expect(popover).toBeVisible();
  await compactBtn.click();
  await expect(popover).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts.at(-1))).toEqual(['a1', '/compact']);

  // Hover opens and leaving closes smoothly when not pinned.
  await trigger.hover();
  await expect(popover).toBeVisible();
  await page.mouse.move(10, 10);
  await expect(popover).toHaveCount(0);

  // Click pins the popover open even after the pointer leaves; Esc closes it.
  await trigger.click();
  await expect(popover).toBeVisible();
  await expect(popover).toHaveAttribute('data-pinned', 'true');
  await page.mouse.move(10, 10);
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);

  // Outside click also closes a pinned popover.
  await trigger.click();
  await expect(popover).toBeVisible();
  await page.locator('[data-acp-input-wrap] textarea').click();
  await expect(popover).toHaveCount(0);

  // Keyboard Tab focus opens the popover; pressing Esc while trigger holds focus closes it
  // without breaking subsequent Tab focus reopen after blurring away.
  const addContextBtn = page.locator('[data-acp-add-context]');
  await addContextBtn.focus();
  await page.keyboard.press('Tab');
  await expect(trigger).toBeFocused();
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press('Shift+Tab');
  await expect(addContextBtn).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(trigger).toBeFocused();
  await expect(popover).toBeVisible();

  // Tabbing into the popover and pressing Esc closes it and returns focus to trigger without reopening.
  await page.keyboard.press('Tab');
  await expect(compactBtn).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
});

test('streaming output displays live ≈tok/s inline with width hysteresis, hides when idle, and preserves turn average in popover', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'running',
        info: { title: '流式速率', updatedAt: null, usage: { used: 84_000, size: 200_000, cost: null } },
        config: {
          modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: '编码模式', description: '' }] },
          models: { currentModelId: 'opus', availableModels: [{ modelId: 'opus', name: 'Claude Opus 4.5', description: null }] },
          options: [],
        },
        timeline: [{ kind: 'message', id: 'u1', role: 'user', text: '生成一段代码', truncated: false, turnId: 'turn-1', subagent: null }],
      }),
      snapshot({
        id: 'a2',
        state: 'running',
        info: { title: '无用量流式', updatedAt: null, usage: null },
        timeline: [{ kind: 'message', id: 'u2', role: 'user', text: '仅流式测试', truncated: false, turnId: 'turn-1', subagent: null }],
      }),
    ],
  });
  await openWorkbench(page);

  const bodyA1 = page.locator('[data-acp-body="a1"]');
  const triggerA1 = bodyA1.locator('[data-acp-context-trigger]');
  const popoverA1 = bodyA1.locator('[data-acp-context-popover]');
  await expect(triggerA1).toBeVisible();
  await expect(bodyA1.locator('[data-acp-rate]')).toHaveCount(0);

  // Stream two chunks 500ms apart (40 tokens each => ~80 tok/s).
  await page.evaluate(() => {
    (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'chunk', messageId: 'm1', role: 'agent', text: 'a'.repeat(160), turnId: 'turn-1' });
  });
  await page.clock.fastForward(500);
  await page.evaluate(() => {
    (window as any).__acpEvent({ sessionId: 'a1', seq: 3, kind: 'chunk', messageId: 'm1', role: 'agent', text: 'a'.repeat(160), turnId: 'turn-1' });
  });

  const rateA1 = bodyA1.locator('[data-acp-rate]');
  await expect(rateA1).toHaveAttribute('data-acp-rate', 'inline');
  await expect(rateA1).toContainText(/≈\d+ tok\/s/);

  // Popover shows live rate and current turn average.
  await triggerA1.click();
  await expect(popoverA1).toBeVisible();
  await expect(popoverA1.locator('[data-acp-popover-live-rate]')).toContainText(/≈\d+ tok\/s/);
  await expect(popoverA1.locator('[data-acp-rate-average="turn"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popoverA1).toHaveCount(0);

  // Tightening the composer collapses inline tok/s to a pulse dot without clipping Stop.
  await page.setViewportSize({ width: 520, height: 900 });
  await bodyA1.locator('[data-acp-input-wrap] textarea').fill('跟进任务');
  await expect(rateA1).toHaveAttribute('data-acp-rate', 'dot');
  await expect(bodyA1.locator('[data-acp-rate-text]')).toHaveCount(0);
  const rowFit = await bodyA1.locator('[data-acp-actions-row]').evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(rowFit.scroll).toBeLessThanOrEqual(rowFit.client + 1);

  // Stall decay hides live rate after inactivity.
  await page.setViewportSize({ width: 1360, height: 900 });
  await bodyA1.locator('[data-acp-input-wrap] textarea').fill('');
  await page.clock.fastForward(3000);
  await expect(bodyA1.locator('[data-acp-rate]')).toHaveCount(0);

  // Turn settles to idle: inline rate stays absent while popover preserves previous turn average.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', { state: 'ready', seq: 4 });
  });
  await expect(bodyA1.locator('[data-acp-rate]')).toHaveCount(0);
  await triggerA1.click();
  await expect(popoverA1.locator('[data-acp-rate-average="previous"]')).toBeVisible();
  await page.keyboard.press('Escape');

  // Conversation without reported usage renders nothing when not streaming, shows live TPS while streaming, and hides cleanly when idle.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  const bodyA2 = page.locator('[data-acp-body="a2"]');
  await expect(bodyA2.locator('[data-acp-context-ring]')).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).__acpEvent({ sessionId: 'a2', seq: 2, kind: 'chunk', messageId: 'm2', role: 'agent', text: 'b'.repeat(80), turnId: 'turn-1' });
  });
  await page.clock.fastForward(500);
  await page.evaluate(() => {
    (window as any).__acpEvent({ sessionId: 'a2', seq: 3, kind: 'chunk', messageId: 'm2', role: 'agent', text: 'b'.repeat(80), turnId: 'turn-1' });
  });
  await expect(bodyA2.locator('[data-acp-context-ring]')).toBeVisible();
  await expect(bodyA2.locator('[data-acp-rate]')).toContainText(/≈\d+ tok\/s/);
  await page.evaluate(() => {
    (window as any).__acpSessionState('a2', { state: 'ready', seq: 4 });
  });
  await expect(bodyA2.locator('[data-acp-context-ring]')).toHaveCount(0);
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

  // A quiet agent has one wait label. It must not also claim to be streaming.
  const status = page.locator('[data-acp-body="a1"] [data-acp-status]');
  await expect(status).toHaveText('等待 Codex 回复');
  await page.clock.fastForward(12_000);
  await expect(status.locator('[data-acp-waited]')).toHaveText(/已等待 \d+ 秒/);

  // While running, submitting queues the message in the composer queue.
  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.fill('下一条跟进任务');
  await input.press('Enter');
  await expect(page.locator('[data-acp-queue]')).toContainText('下一条跟进任务');

  // An unanswered normal stop must not block escalation.
  await page.evaluate(() => { (window as any).__acpTest.holdStop = true; });
  // Clicking Stop calls acp_cancel.
  const stopBtn = page.locator('[data-acp-actions] button').filter({ hasText: /停止/ }).first();
  await expect(stopBtn).toBeVisible();
  await stopBtn.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.cancels)).toEqual(['a1']);

  // After 6 seconds in stopping state, Force-Stop becomes available and invokes acp_force_stop.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', { state: 'stopping', stoppingSince: Date.now() - 7000, seq: 3 });
  });
  await expect(status).toHaveText('正在停止');
  await page.clock.fastForward(6500);

  const forceBtn = page.locator('[data-acp-actions] button[data-variant="force-stop"]');
  await expect(forceBtn).toBeVisible();
  await forceBtn.click();
  await expect(page.locator('[data-acp-confirm-action]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.forceStops)).toEqual([]);
  await page.locator('[data-acp-confirm-action] [data-confirm]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.forceStops)).toEqual(['a1']);
});

test('suggested follow-ups fill the draft with Tab or a click, never send, hide on Esc or typing, and render nothing when absent', async ({ page }) => {
  const suggestions = [
    { label: '运行测试', prompt: '运行 npm test 并汇总失败用例' },
    { label: '写提交说明', prompt: '为本轮改动写一段提交说明' },
    { label: '解释改动', prompt: '逐个文件解释这次改了什么' },
    { label: '第四条', prompt: '不会出现的第四条' },
  ];
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', suggestions, commands: [{ name: 'review', description: '审查当前改动', inputHint: null }], timeline: [agentMessage('m1', '已完成。')] }),
      snapshot({ id: 'a2', timeline: [agentMessage('m2', '没有建议的 agent。')] }),
    ],
  });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const input = body.locator('[data-acp-input-wrap] textarea');
  const chips = body.locator('[data-acp-suggestions] [data-acp-suggestion]');
  await expect(chips).toHaveCount(3);
  await expect(chips.first()).toHaveAttribute('title', '运行 npm test 并汇总失败用例');
  await expect(input).toHaveAttribute('placeholder', /运行 npm test 并汇总失败用例/);

  // Tab takes the first suggestion into the draft; nothing is sent.
  await input.focus();
  await page.keyboard.press('Tab');
  await expect(input).toHaveValue('运行 npm test 并汇总失败用例');
  await expect(input).toBeFocused();
  await expect(body.locator('[data-acp-suggestions]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);

  // Clearing the draft does not bring the accepted list back.
  await draftCaretSettled(page);
  await input.fill('');
  await expect(body.locator('[data-acp-suggestions]')).toHaveCount(0);

  // A new list shows again; a click fills the draft and does not send either.
  await page.evaluate((list) => (window as any).__acpSessionState('a1', { suggestions: list, seq: 2 }), suggestions.slice(1));
  await expect(chips).toHaveCount(3);
  await chips.nth(1).click();
  await expect(input).toHaveValue('逐个文件解释这次改了什么');
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);

  // Esc puts a fresh list away; typing a character does too.
  await draftCaretSettled(page);
  await input.fill('');
  await page.evaluate(() => (window as any).__acpSessionState('a1', { suggestions: [{ label: '继续', prompt: '继续下一步' }], seq: 3 }));
  await expect(chips).toHaveCount(1);
  await input.focus();
  await page.keyboard.press('Escape');
  await expect(body.locator('[data-acp-suggestions]')).toHaveCount(0);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { suggestions: [{ label: '再来', prompt: '再来一次' }], seq: 4 }));
  await expect(chips).toHaveCount(1);
  await input.type('x');
  await expect(body.locator('[data-acp-suggestions]')).toHaveCount(0);
  await input.fill('');
  await expect(body.locator('[data-acp-suggestions]')).toHaveCount(0);

  // The `/` menu keeps its own Tab, and an IME composition keeps Tab as well.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { suggestions: [{ label: '审查', prompt: '请审查改动' }], seq: 5 }));
  await expect(chips).toHaveCount(1);
  await input.focus();
  await input.dispatchEvent('compositionstart', { data: '' });
  await input.evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, isComposing: true })));
  await input.dispatchEvent('compositionend', { data: '' });
  await expect(input).toHaveValue('');
  await input.type('/rev');
  await expect(body.locator('[data-acp-menu="commands"]')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(input).toHaveValue('/review ');
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);

  // An agent that publishes no suggestions shows no trace of them.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  const other = page.locator('[data-acp-body="a2"]');
  await expect(other.locator('[data-acp-input-wrap] textarea')).toBeVisible();
  await expect(other.locator('[data-acp-suggestions]')).toHaveCount(0);
});

test('suggestions retire while a turn runs and stay away for the list that turn answered', async ({ page }) => {
  const list = [{ label: '运行测试', prompt: '运行 npm test' }];
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', suggestions: list, timeline: [agentMessage('m1', '完成')] })] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  await expect(body.locator('[data-acp-suggestion]')).toHaveCount(1);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 2 }));
  await expect(body.locator('[data-acp-suggestions]')).toHaveCount(0);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', seq: 3 }));
  await expect(body.locator('[data-acp-input-wrap] textarea')).toBeEnabled();
  await expect(body.locator('[data-acp-suggestions]')).toHaveCount(0);
});

test('the / and @ menus share one width with one-line rows; @ names its category and keeps prose out of monospace', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      commands: [
        { name: 'review', description: '审查当前工作区的所有改动，并按严重程度列出问题、建议与需要补充的测试，这是一段很长的说明', inputHint: null },
        { name: 'compact', description: '压缩上下文', inputHint: null },
      ],
    })],
    files: ['src/app.tsx', 'src/cache.ts'],
    promptFixtures: [{ id: 'pr-1', title: '发布检查清单', body: '请按发布清单检查', tags: [] }],
  });
  await openWorkbench(page);
  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.fill('/');
  const slash = page.locator('[data-acp-menu="commands"]');
  await expect(slash).toBeVisible();
  const slashBox = (await slash.boundingBox())!;
  expect(slashBox.width).toBeGreaterThanOrEqual(320);
  const row = slash.locator('[data-acp-command="review"]');
  const detail = row.locator('[title]').first();
  // The description stays on one line beside the name and ellipsizes.
  const metrics = await detail.evaluate((el) => ({ lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight || '16')), white: getComputedStyle(el).whiteSpace, overflow: getComputedStyle(el).textOverflow }));
  expect(metrics.white).toBe('nowrap');
  expect(metrics.overflow).toBe('ellipsis');
  const nameBox = (await row.locator('[data-mono]').boundingBox())!;
  const detailBox = (await detail.boundingBox())!;
  expect(Math.abs((nameBox.y + nameBox.height / 2) - (detailBox.y + detailBox.height / 2))).toBeLessThanOrEqual(3);

  await input.fill('@');
  const mention = page.locator('[data-acp-menu="files"]');
  await expect(mention).toBeVisible();
  const mentionBox = (await mention.boundingBox())!;
  expect(Math.abs(mentionBox.width - slashBox.width)).toBeLessThanOrEqual(1);
  const head = mention.locator('[data-acp-menu-head]');
  await expect(head).toHaveText('文件与上下文');
  await mention.locator('[data-mention-category="files"]').click();
  await expect(head).toHaveText('会话目录内的文件');
  await expect(mention.locator('[data-mention-kind="directory"] [data-mono], [data-mention-kind="file"] [data-mono]').first()).toBeVisible();
  await mention.locator('[data-mention-category="prompts"]').click();
  await expect(head).toHaveText('Prompt 模板');
  const promptLabel = mention.locator('[data-mention-kind="prompt"] span[title]').first();
  await expect(promptLabel).toContainText('发布检查清单');
  await expect(promptLabel).not.toHaveAttribute('data-mono', /.*/);
  const family = await promptLabel.evaluate((el) => getComputedStyle(el).fontFamily);
  const monoFamily = await mention.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--font-mono'));
  expect(family).not.toBe(monoFamily.trim());
});

test('a long queued draft keeps the @ list in the pane and shows the matching filename', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 560 });
  const prefix = 'src/features/conversations/desktop-workbench/command-palette/components/';
  const files = Array.from({ length: 16 }, (_, index) => prefix + 'PopoverItem-' + String(index).padStart(2, '0') + '.tsx');
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      queue: {
        items: files.slice(0, 4).map((text, index) => ({
          id: 'q' + index, text, attachments: [], labels: [], immediate: false, editing: false,
        })),
        paused: false,
        error: '',
      },
    })],
    files,
  });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const input = body.locator('[data-acp-input-wrap] textarea');
  const draft = '请核对这组修改\n'.repeat(12);
  await input.fill(draft + '@Popover');
  const menu = body.locator('[data-acp-menu="files"]');
  const options = menu.getByRole('option');
  await expect(options).toHaveCount(files.length);
  await expect(menu).toBeInViewport({ ratio: 1 });
  expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual((await body.boundingBox())!.y);
  await input.press('End');
  const last = options.last();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await expect(last.locator('mark').last()).toBeInViewport();
  const path = (await last.getAttribute('data-mention-path'))!;
  await expect(last.locator('span[title]').first()).toHaveAttribute('title', path);
  await input.press('Enter');
  await expect(input).toHaveValue(draft + '@' + path + ' ');
  await expect(menu).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
});

test('at 720px the input, dock and timeline share edges, the thought level keeps its sparkle and auto-approve stays in sight while on', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 860 });
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      autoApprove: true,
      autoApproveToggle: true,
      config: {
        modes: null,
        models: null,
        options: [{ id: 'effort', name: '思考强度', description: null, category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: '低', description: null }, { value: 'medium', name: '中', description: null }] }],
      },
      timeline: [agentMessage('m1', '窄屏下的回复正文。')],
    })],
  });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const card = body.locator('[data-acp-composer-card]');
  await expect(card).toBeVisible();
  const column = (await body.locator('[data-acp-rows]').boundingBox())!;
  const input = (await card.boundingBox())!;
  expect(Math.abs(input.x - column.x)).toBeLessThanOrEqual(1);
  expect(Math.abs((input.x + input.width) - (column.x + column.width))).toBeLessThanOrEqual(1);

  // Folded settings: the thought level reads with its sparkle; the switch that is on stays out of the menu.
  const trigger = body.locator('[data-acp-settings="menu"] button[aria-haspopup="true"]');
  await expect(trigger).toHaveAttribute('data-thought-lead', 'true');
  const pill = body.locator('[data-acp-auto-approve-pill]');
  await expect(pill).toBeVisible();
  await expect(pill).toHaveAttribute('aria-pressed', 'true');
  await trigger.click();
  await expect(page.locator('[data-acp-auto-approve-switch]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Turning it off leaves a single control in the profile list.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { autoApprove: false, seq: 2 }));
  await expect(pill).toHaveCount(0);
  await trigger.click();
  const group = page.locator('[data-acp-permission-profile-group]');
  await expect(group.getByRole('radio')).toHaveCount(3);
  await expect(page.locator('[data-acp-auto-approve-switch]')).toHaveCount(0);
  const manual = group.locator('[data-profile-option="manual"]');
  await expect(manual).toHaveAttribute('aria-checked', 'true');
  await manual.press('ArrowUp');
  const yolo = group.locator('[data-profile-option="auto_yolo"]');
  await expect(yolo).toBeFocused();
  await expect(yolo).toContainText('目录外访问');
  expect(await page.evaluate(() => (window as any).__acpTest.permissionProfileChanges)).toEqual([]);
  await yolo.press('Enter');
  await expect(yolo).toHaveAttribute('aria-checked', 'true');
  await expect(pill).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await pill.click();
  await expect(pill).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__acpTest.autoApproveChanges)).toEqual([['a1', false]]);
});

test('a settings search isolates the match, and a startup-only YOLO choice cannot be activated', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 560 });
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      autoApprove: false,
      autoApproveToggle: false,
      permissionProfile: 'manual',
      config: {
        modes: null, models: null,
        options: Array.from({ length: 8 }, (_, index) => ({
          id: 'item-' + index, name: '开关 ' + index, description: null, category: 'custom', type: 'boolean',
          currentValue: index === 0, options: [],
        })),
      },
    })],
  });
  await openWorkbench(page);
  const trigger = page.locator('[data-acp-settings="menu"] > button[aria-haspopup]').first();
  await trigger.click();
  const menu = page.locator('[data-acp-settings-popover]');
  const filter = menu.locator('[data-acp-settings-filter]');
  await expect(filter).toBeFocused();
  await expect(menu).toBeInViewport({ ratio: 1 });
  expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual((await page.locator('[data-acp-main]').boundingBox())!.y);
  const group = menu.locator('[data-acp-permission-profile-group]');
  await expect(group).toContainText('只能在启动时开启 YOLO');
  await expect(group.locator('[data-profile-option="auto_yolo"]')).toBeDisabled();
  await filter.fill('开关 6');
  await expect(group).toHaveCount(0);
  await expect(menu.getByRole('switch')).toHaveCount(1);
  await expect(menu.getByRole('switch')).toHaveAccessibleName('开关 6');
  await filter.fill('工作区安全');
  await expect(menu.getByRole('switch')).toHaveCount(0);
  const manual = group.locator('[data-profile-option="manual"]');
  await manual.press('ArrowUp');
  const safe = group.locator('[data-profile-option="workspace_safe"]');
  await expect(safe).toBeFocused();
  await safe.press('Space');
  await expect(safe).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('[data-acp-permission-profile-pill]')).toBeVisible();
  await expect(page.locator('[data-acp-auto-approve-pill]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => (window as any).__acpTest.permissionProfileChanges)).toEqual([['a1', 'workspace_safe']]);
});

test('composer popovers stay inside a narrow split when the pane resizes', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 620 });
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      autoApproveToggle: true,
      commands: [{ name: 'compact', description: '压缩上下文', inputHint: null }],
      info: { title: '分屏会话', updatedAt: null, usage: { used: 165000, size: 200000, cost: { amount: 0.18, currency: 'USD' } } },
      config: {
        modes: null, models: null,
        options: [{
          id: 'effort', name: '思考强度', category: 'thought_level', type: 'select', currentValue: 'high', description: null,
          options: Array.from({ length: 14 }, (_, index) => ({
            name: '档位 ' + index, value: index ? String(index) : 'high', description: '选项说明 '.repeat(7), group: null,
          })),
        }],
      },
    })],
  });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const pane = body.locator('[data-acp-main]');
  const limit = (width: number) => body.evaluate((el, width) => { (el as HTMLElement).style.maxWidth = width + 'px'; }, width);
  const fits = async (selector: string) => {
    const panel = body.locator(selector);
    await expect(panel).toBeVisible();
    await expect.poll(() => panel.evaluate(el => {
      const bounds = el.closest('[data-acp-main]')!.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom
        && el.scrollWidth <= el.clientWidth + 1;
    })).toBe(true);
  };
  await limit(410);
  const settings = pane.locator('[data-acp-settings="menu"] > button[aria-haspopup]').first();
  await settings.click();
  await fits('[data-acp-settings-popover]');
  await limit(320);
  await fits('[data-acp-settings-popover]');
  await pane.locator('[data-acp-settings-popover] [data-setting] button').first().click();
  await fits('[data-acp-picker]');
  await page.keyboard.press('Escape');
  await pane.locator('[data-acp-context-trigger]').click();
  await fits('[data-acp-context-popover]');
  const usage = (await pane.locator('[data-acp-context-popover]').boundingBox())!;
  const input = pane.locator('[data-acp-input-wrap] textarea');
  expect(usage.y + usage.height).toBeLessThanOrEqual((await input.boundingBox())!.y);
  await input.click();
  await expect(input).toBeFocused();
  await expect(pane.locator('[data-acp-context-popover]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
  await pane.locator('[data-acp-add-context]').click();
  await fits('[data-acp-context-menu]');
  await pane.locator('[data-acp-context-item="secrets"]').click();
  await fits('[data-acp-secret-picker]');
  await page.keyboard.press('Escape');
  await expect(pane.locator('[data-acp-secret-picker]')).toHaveCount(0);
});

/** A running conversation whose input holds a draft, with pickers that fill the action row. */
function queueingConversation() {
  return snapshot({
    id: 'a1',
    state: 'running',
    foreground: { ...snapshot({ id: 'a1' }).foreground, actionTurnId: 'turn-1' },
    agent: { ...snapshot({ id: 'a1' }).agent!, sessionCapabilities: { ...snapshot({ id: 'a1' }).agent!.sessionCapabilities, steer: false } },
    autoApprove: false,
    autoApproveToggle: true,
    info: { title: '排队与停止', updatedAt: null, usage: { used: 120_000, size: 200_000, cost: null } },
    config: {
      modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: '编码模式', description: '' }, { id: 'plan', name: '规划模式', description: '' }] },
      models: { currentModelId: 'opus', availableModels: [{ modelId: 'opus', name: 'Claude Opus 4.5', description: null }, { modelId: 'sonnet', name: 'Claude Sonnet 4.5', description: null }] },
      options: [
        { id: 'effort', name: '思考强度', description: null, category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low', name: '低', description: null }, { value: 'high', name: '高', description: null }] },
        { id: 'sandbox', name: '沙箱', description: null, category: null, type: 'select', currentValue: 'workspace', options: [{ value: 'workspace', name: '工作区可写', description: null }, { value: 'read', name: '只读', description: null }] },
      ],
    },
    timeline: [{ kind: 'message', id: 'u1', role: 'user', text: '执行长任务', truncated: false, turnId: 'turn-1', subagent: null }],
  });
}

test('a running turn with a draft keeps one switchable send action and 停止 inside the card at 1360px and 720px, with readable pickers and no key hints', async ({ page }) => {
  await installAcpMock(page, { conversations: [queueingConversation()] });
  await openWorkbench(page);
  for (const width of [1360, 720]) await test.step(`${width}px`, async () => {
    await page.setViewportSize({ width, height: 900 });
    // The row folds after the new width was laid out.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const body = page.locator('[data-acp-body="a1"]');
    const card = body.locator('[data-acp-composer-card]');
    await body.locator('[data-acp-input-wrap] textarea').fill('下一条跟进任务');
    const enqueue = card.locator('[data-acp-enqueue]');
    const sendNow = card.locator('[data-acp-switch-send]');
    const stop = card.locator('[data-acp-primary] button[data-variant="stop"]');
    await expect(enqueue).toBeVisible();
    await expect(sendNow).toBeVisible();
    await expect(stop).toBeVisible();
    await expect(page.locator('[data-acp-key-hint]')).toHaveCount(0);

    // The switch names the alternative but performs no RPC.
    await expect(sendNow).toHaveAttribute('aria-label', '切换为中断后发送');
    const cardBox = (await card.boundingBox())!;
    const boxes = [await enqueue.boundingBox(), await sendNow.boundingBox(), await stop.boundingBox()].map((box) => box!);
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
      expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
      expect(box.y).toBeGreaterThanOrEqual(cardBox.y);
      expect(box.y + box.height).toBeLessThanOrEqual(cardBox.y + cardBox.height);
    }
    // The two actions and their switch never overlap, and 停止 is never clipped by the row.
    expect(boxes[0].x + boxes[0].width).toBeLessThanOrEqual(boxes[1].x + 0.5);
    expect(boxes[1].x + boxes[1].width).toBeLessThanOrEqual(boxes[2].x + 0.5);
    const row = await card.locator('[data-acp-actions-row]').evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    expect(row.scroll).toBeLessThanOrEqual(row.client + 1);

    // A picker on the row is shown whole or folded into the menu, never squeezed to a stub.
    // A cut-off value is only allowed at the picker's own width cap, not because the row squeezed it.
    const squeezed = await card.locator('[data-acp-settings]').evaluate((root) => {
      const cut = (el: Element) => el.scrollWidth > el.clientWidth + 1;
      const capped = (el: Element) => {
        const max = parseFloat(getComputedStyle(el).maxWidth);
        return Number.isFinite(max) && el.getBoundingClientRect().width >= max - 1;
      };
      const values = Array.from(root.querySelectorAll('[data-setting] [data-setting-value]'))
        .filter((value) => cut(value) && !capped(value.closest('[data-setting]')!));
      const summaries = Array.from(root.querySelectorAll('[data-summary] > span'))
        .filter((summary) => getComputedStyle(summary).display !== 'none' && cut(summary) && !capped(summary));
      return [...values, ...summaries].map((el) => el.textContent);
    });
    expect(squeezed).toEqual([]);
  });
});

test('a pane too narrow for the row folds the pickers, then wraps, and never clips 停止', freshPage('addInitScript narrows the input'), async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  // A narrow pane, as in a split: the input itself is 340px wide.
  await page.addInitScript(() => addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = '[data-acp-composer] { width: 340px !important; max-width: 340px !important; }';
    document.head.append(style);
  }));
  await installAcpMock(page, { conversations: [queueingConversation()] });
  await openWorkbench(page);
  const card = page.locator('[data-acp-body="a1"] [data-acp-composer-card]');
  const input = card.locator('[data-acp-input-wrap] textarea');
  const row = card.locator('[data-acp-actions-row]');
  await expect(input).toBeVisible();
  await expect(row).not.toHaveAttribute('data-fold', '6');

  await input.fill('下一条跟进任务');
  const sendNow = card.locator('[data-acp-switch-send]');
  const stop = card.locator('[data-acp-primary] button[data-variant="stop"]');
  await expect(sendNow).toHaveAttribute('aria-label', '切换为中断后发送');
  await expect(sendNow).not.toContainText('立即发送');
  await expect(card.locator('[data-acp-settings="inline"]')).toHaveCount(0);
  const cardBox = (await card.boundingBox())!;
  for (const box of [await card.locator('[data-acp-enqueue]').boundingBox(), await sendNow.boundingBox(), await stop.boundingBox()].map((value) => value!)) {
    expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
    expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
    expect(box.y + box.height).toBeLessThanOrEqual(cardBox.y + cardBox.height);
  }
  const fit = await row.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(fit.scroll).toBeLessThanOrEqual(fit.client + 1);

  // Without the draft there is only 停止, and the row unfolds the word-bearing buttons again.
  await input.fill('');
  await expect(sendNow).toHaveCount(0);
  await expect(row).not.toHaveAttribute('data-fold', /^[56]$/);
});

test('AcpContextRing surfaces quota/subagent usage metadata and invokes native session/compact when declared; AcpComposer inserts Prompt Secret placeholder without plaintext', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      agent: {
        protocolVersion: 2,
        agentInfo: { name: 'agent', title: 'Agent', version: '2.0.0' },
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { list: true, resume: true, delete: false, close: true, fork: true, compact: true },
        loadSession: true,
        authMethods: [],
        systemPrompt: { append: true, override: false },
        logout: false,
      },
      commands: [],
      info: {
        title: 'Usage & Secrets',
        updatedAt: null,
        usage: {
          used: 48000,
          size: 200000,
          cost: { amount: 0.24, currency: 'USD' },
          meta: {
            tier: 'pro',
            turnInputTokens: 3200,
            turnOutputTokens: 850,
            subagentTokens: 9200,
            modelUsage: [
              { model: 'claude-sonnet-4-6', inputTokens: 30000, outputTokens: 18000, cachedTokens: 6000 },
            ],
          },
        },
      },
    })],
    promptSecrets: [
      {
        id: '00000000-0000-0000-0000-000000000011',
        alias: 'prod_api_token',
        reference: '{{cliora-secret:00000000-0000-0000-0000-000000000011}}',
        status: 'available',
      },
      {
        id: '00000000-0000-0000-0000-000000000022',
        alias: 'staging_db_key',
        reference: '{{cliora-secret:00000000-0000-0000-0000-000000000022}}',
        status: 'missing',
      },
    ],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  // 1. AcpContextRing surfaces quota/subagent/model usage metadata and triggers native acp_compact (not `/compact` prompt).
  await body.locator('[data-acp-context-trigger]').click();
  const popover = body.locator('[data-acp-context-popover]');
  await expect(popover.locator('[data-acp-context-meta]')).toBeVisible();
  await expect(popover.locator('[data-acp-usage-tier="pro"]')).toBeVisible();
  await expect(popover.locator('[data-acp-usage-turn]')).toContainText('3.2K');
  await expect(popover.locator('[data-acp-usage-subagent]')).toContainText('9.2K');
  await expect(popover.locator('[data-acp-usage-model="claude-sonnet-4-6"]')).toContainText('30K');
  await popover.locator('[data-acp-context-compact]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.compacts)).toEqual(['a1']);
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);

  // 2. Prompt Secret reference picker lists aliases + statuses (zero plaintext) and inserts only {{cliora-secret:<uuid>}}.
  await body.locator('[data-acp-add-context]').click();
  await page.locator('[data-acp-context-item="secrets"]').click();
  const picker = page.locator('[data-acp-secret-picker]');
  await expect(picker).toBeVisible();
  await expect(picker.locator('[data-acp-secret-item="00000000-0000-0000-0000-000000000011"]')).toContainText('prod_api_token');
  await expect(picker.locator('[data-acp-secret-item="00000000-0000-0000-0000-000000000022"]')).toHaveAttribute('data-secret-status', 'missing');
  await picker.locator('[data-acp-secret-item="00000000-0000-0000-0000-000000000011"]').click();
  await expect(picker).toHaveCount(0);
  await expect(body.locator('[data-acp-input-wrap] textarea')).toHaveValue('{{cliora-secret:00000000-0000-0000-0000-000000000011}}');
  expect(await page.evaluate(() => (window as any).__acpTest.promptSecretQueries)).toBeGreaterThanOrEqual(1);
});

test('Switching, cancelling, then confirming an interrupt preserves the draft until confirmation', async ({ page }) => {
  await installAcpMock(page, { conversations: [queueingConversation()] });
  await openWorkbench(page);
  const input = page.locator('[data-acp-body="a1"] [data-acp-input-wrap] textarea');
  await input.fill('中断后补充');
  const send = page.locator('[data-acp-enqueue]');
  await expect(send).toHaveText('排队发送');
  await page.locator('[data-acp-switch-send]').press('Enter');
  await expect(send).toHaveText('中断后发送');
  await send.click();
  const dialog = page.locator('[data-acp-confirm-action]');
  await dialog.getByText('取消').click();
  await expect(input).toHaveValue('中断后补充');
  expect(await page.evaluate(() => (window as any).__acpTest.cancels)).toEqual([]);
  await send.click();
  await dialog.locator('[data-confirm]').click();
  await expect(input).toHaveValue('');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.cancels)).toEqual(['a1']);
});

test('file attachments show numbered chips, insert inline refs on click or Enter, clean up on removal, and renumber on send', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', directory: 'C:/work' })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const input = body.locator('[data-acp-input-wrap] textarea');
  const box = await body.locator('[data-acp-composer-card]').boundingBox();
  expect(box).not.toBeNull();

  // Drop two files with similar prefixes into the composer.
  await page.evaluate(({ x, y }) => {
    (window as any).__acpDrop(
      [
        'C:/work/示例印务出刊计划导入模板-20300110.xlsx',
        'C:/work/示例印务入刊计划导入模板-20300111.xlsx',
      ],
      { x, y },
    );
  }, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });

  const chip1 = body.locator('[data-acp-context-bar] [data-attachment="file"][data-file-index="1"]');
  const chip2 = body.locator('[data-acp-context-bar] [data-attachment="file"][data-file-index="2"]');
  await expect(chip1).toBeVisible();
  await expect(chip2).toBeVisible();
  await expect(chip1).toContainText('文件 1');
  await expect(chip2).toContainText('文件 2');

  // Dropping files does NOT force-insert references into the empty input.
  await expect(input).toHaveValue('');
  await expect(chip1).not.toHaveAttribute('data-referenced', '');

  // Click chip 1 body to insert [文件 1] at cursor; chip 1 reflects referenced state.
  await input.click();
  await input.fill('请对比');
  await chip1.locator('[data-acp-file-ref-trigger="1"]').click();
  await expect(input).toHaveValue('请对比 [文件 1] ');
  await expect(chip1).toHaveAttribute('data-referenced', '');
  await expect(chip2).not.toHaveAttribute('data-referenced', '');

  // The same action can be reached once by keyboard.
  await input.type('和');
  await chip2.getByRole('button', { name: /插入引用/ }).press('Enter');
  await expect(input).toHaveValue('请对比 [文件 1] 和 [文件 2] ');
  await expect(chip2).toHaveAttribute('data-referenced', '');

  // Removing file 1 strips [文件 1] cleanly while preserving [文件 2].
  await chip1.locator('button[aria-label*="移除附件"]').click();
  await expect(chip1).toHaveCount(0);
  await expect(input).toHaveValue('请对比 和 [文件 2] ');

  // Sending renumbers [文件 2] -> [文件 1] to match the single submitted file attachment.
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts.at(-1))).toEqual(['a1', '请对比 和 [文件 1]']);
  const sentAttachments = await page.evaluate(() => (window as any).__acpTest.attachments.at(-1)?.[1]);
  expect(sentAttachments).toEqual([{ type: 'file', path: 'C:/work/示例印务入刊计划导入模板-20300111.xlsx' }]);
});

test('attachment lists preserve the reply, distinguish matching names and keep insert and remove reachable', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 560 });
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: [agentMessage('m1', '待核对的文件。')] })],
  });
  await openWorkbench(page);
  const card = page.locator('[data-acp-composer-card]');
  const input = card.locator('[data-acp-input-wrap] textarea');
  const drop = async (paths: string[]) => {
    const box = (await input.boundingBox())!;
    await page.evaluate(({ paths, x, y }) => {
      (window as any).__acpDrop(paths, { x, y });
    }, { paths, x: box.x + 12, y: box.y + 12 });
  };
  const draft = '检查内容和更新日期\n'.repeat(10);
  await input.fill(draft);
  await drop(['C:/work/desktop/src/index.ts', 'C:/work/web/src/index.ts']);
  const tray = card.locator('[data-acp-context-bar]');
  const items = tray.locator('[data-attachment="file"]');
  await expect(items.first()).toContainText('desktop/src/index.ts');
  await expect(items.last()).toContainText('web/src/index.ts');
  await expect(items.first().getByRole('button', { name: /插入引用/ })).toHaveCount(1);
  await drop(Array.from({ length: 12 }, (_, index) => 'C:/work/SessionWorkbenchConversationSettings-' + index + '.module.css'));
  await expect(items).toHaveCount(14);
  await expect(items.last()).toBeInViewport({ ratio: 0.98 });
  await expect(card).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('待核对的文件。', { exact: true }).first()).toBeInViewport();
  const dimensions = await tray.evaluate(el => ({ height: el.clientHeight, total: el.scrollHeight, extra: el.scrollWidth - el.clientWidth }));
  expect(dimensions.total).toBeGreaterThan(dimensions.height);
  expect(dimensions.extra).toBeLessThanOrEqual(1);
  // Dropping an existing file again should reveal it without adding a duplicate.
  await drop(['C:/work/desktop/src/index.ts']);
  await expect(items.first()).toBeInViewport({ ratio: 0.98 });
  await expect(items).toHaveCount(14);
  const insert = items.first().getByRole('button', { name: /插入引用/ });
  await insert.focus();
  await insert.press('Enter');
  await expect(input).toHaveValue(/\[文件 1\]/);
  await items.first().getByRole('button', { name: /移除附件/ }).click();
  await expect(items.first()).not.toContainText('web/src/');
  await expect(input).not.toHaveValue(/\[文件 1\]/);
});

test('typing inside a multi-line draft never collapses composer height or jitters the timeline scroll above', async ({ page }) => {
  const longTimeline = Array.from({ length: 18 }, (_, idx) =>
    agentMessage(
      `m-${idx}`,
      `验证轮次 ${idx + 1}：原单 DM20300101ABCD0000${idx} 最终绑定成功，服务端处理完成且数据落库。\n\n- 计划号：DM20300101ABCD0000${idx}\n- 结论：通过`,
    ),
  );
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: longTimeline })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const log = body.locator('[data-acp-timeline-frame] [role="log"]');
  const input = body.locator('[data-acp-input-wrap] textarea');
  await expect(log).toBeVisible();

  // Wait until Markdown content finishes hydrating and the timeline is scrollable and settled at the bottom.
  await expect(log.locator('li').last()).toBeVisible();
  await expect.poll(() => log.evaluate((el) => el.scrollHeight - el.clientHeight > 200 && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 4)).toBe(true);

  // Fill a 2-line draft and let its height settle.
  await input.click();
  await input.fill('POSITION展馆-ABC画册编辑部\nDEF-1-DEF装帧设计部 陈列点换成');
  await expect.poll(() => input.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(50);

  // Settle the timeline at the bottom after the 2-line growth, then instrument scroll events and scrollTop drift.
  await log.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  await page.evaluate(() => {
    const logEl = document.querySelector('[data-acp-body="a1"] [data-acp-timeline-frame] [role="log"]') as HTMLElement;
    const initialTop = logEl.scrollTop;
    const initialClientHeight = logEl.clientHeight;
    let scrollEvents = 0;
    let maxScrollDrift = 0;
    let maxHeightDrift = 0;
    const onScroll = () => {
      scrollEvents += 1;
      maxScrollDrift = Math.max(maxScrollDrift, Math.abs(logEl.scrollTop - initialTop));
    };
    const ro = new ResizeObserver(() => {
      maxHeightDrift = Math.max(maxHeightDrift, Math.abs(logEl.clientHeight - initialClientHeight));
    });
    logEl.addEventListener('scroll', onScroll, { passive: true });
    ro.observe(logEl);
    (window as any).__jitterProbe = {
      read: () => ({
        scrollEvents,
        maxScrollDrift: Math.max(maxScrollDrift, Math.abs(logEl.scrollTop - initialTop)),
        maxHeightDrift: Math.max(maxHeightDrift, Math.abs(logEl.clientHeight - initialClientHeight)),
      }),
      cleanup: () => {
        logEl.removeEventListener('scroll', onScroll);
        ro.disconnect();
      },
    };
  });

  // Type several characters on line 2 without wrapping to line 3.
  for (const ch of ['e', 'e', 'e', 'e', 'e', 'e']) {
    await input.type(ch);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }

  const probe = await page.evaluate(() => {
    const result = (window as any).__jitterProbe.read();
    (window as any).__jitterProbe.cleanup();
    return result;
  });
  expect(probe.maxHeightDrift).toBe(0);
  expect(probe.maxScrollDrift).toBeLessThanOrEqual(1);
  expect(probe.scrollEvents).toBeLessThanOrEqual(1);
});

test('UX polish: multi-line history caret nav, menu chrome mousedown, secret picker keyboard insert, and two-click queue clear', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work',
        state: 'running',
        timeline: [
          { kind: 'message', id: 'u-old', role: 'user', text: '旧消息', truncated: false, turnId: 't-old', subagent: null, attachments: [] },
          { kind: 'message', id: 'u-multi', role: 'user', text: '第一行内容\n第二行内容', truncated: false, turnId: 't-multi', subagent: null, attachments: [] },
        ],
        queue: {
          items: [
            { id: 'q1', text: '排队任务一', attachments: [], labels: [], immediate: false, editing: false },
            { id: 'q2', text: '排队任务二', attachments: [], labels: [], immediate: false, editing: false },
          ],
          paused: false,
          error: '',
        },
      }),
    ],
    files: ['src/app.tsx', 'src/cache.ts'],
    promptSecrets: [
      { id: 's-1', alias: 'alpha_token', reference: '{{cliora-secret:00000000-0000-0000-0000-000000000001}}', status: 'available' },
      { id: 's-2', alias: 'beta_token', reference: '{{cliora-secret:00000000-0000-0000-0000-000000000002}}', status: 'available' },
    ],
  });
  await openWorkbench(page);
  expect(pageErrors).toEqual([]);

  const body = page.locator('[data-acp-body="a1"]');
  const input = body.locator('[data-acp-input-wrap] textarea');

  // 1. Multi-line history recall: ArrowUp on line 2 moves caret to line 1 instead of jumping to older entry.
  await input.click();
  await input.press('ArrowUp');
  await expect(input).toHaveValue('第一行内容\n第二行内容');
  await draftCaretSettled(page);
  await input.press('ArrowUp');
  await expect(input).toHaveValue('第一行内容\n第二行内容');
  // Once caret is on line 1, ArrowUp moves to the older history entry.
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
  await input.press('ArrowUp');
  await expect(input).toHaveValue('旧消息');
  await draftCaretSettled(page);

  // 2. Clicking non-option chrome inside `@` menu keeps textarea focused and menu open.
  await input.fill('@');
  const menu = body.locator('[data-acp-menu="files"]');
  await expect(menu).toBeVisible();
  await menu.locator('[data-acp-menu-head]').click();
  await expect(menu).toBeVisible();
  await input.fill('');

  // 3. Secret picker supports ArrowDown + Enter keyboard selection.
  await body.locator('[data-acp-add-context]').click();
  await page.locator('[data-acp-context-item="secrets"]').click();
  const secretSearch = page.locator('[data-acp-secret-search]');
  await expect(secretSearch).toBeFocused();
  await secretSearch.press('ArrowDown');
  await expect(page.locator('[data-acp-secret-item="s-2"]')).toHaveAttribute('aria-selected', 'true');
  await secretSearch.press('Enter');
  await expect(input).toHaveValue('{{cliora-secret:00000000-0000-0000-0000-000000000002}}');

  // 4. Queue Clear All requires a second confirmation click before removing queued prompts.
  const clearBtn = body.locator('[data-acp-queue-clear]');
  await expect(clearBtn).toHaveText('清空');
  await clearBtn.click();
  await expect(clearBtn).toHaveAttribute('data-confirming', '');
  await expect(clearBtn).toContainText('确认清空');
  await expect(body.locator('[data-acp-queue-item]')).toHaveCount(2);
  await clearBtn.click();
  await expect(body.locator('[data-acp-queue-item]')).toHaveCount(0);
});

test('R2: AcpQueue supports move-up/down buttons and drag-and-drop reorder synced with host queue', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work',
        state: 'running',
        timeline: [
          { kind: 'message', id: 'u-1', role: 'user', text: '正在运行任务', truncated: false, turnId: 't-1', subagent: null, attachments: [] },
        ],
        queue: {
          items: [
            { id: 'q1', text: '第一条任务', attachments: [], labels: [], immediate: false, editing: false },
            { id: 'q2', text: '第二条任务', attachments: [], labels: [], immediate: false, editing: false },
            { id: 'q3', text: '第三条任务', attachments: [], labels: [], immediate: false, editing: false },
          ],
          paused: false,
          error: '',
        },
      }),
    ],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const items = body.locator('[data-acp-queue-item]');
  await expect(items).toHaveCount(3);
  const readOrder = () => items.evaluateAll((els) => els.map((el) => el.getAttribute('data-entry-id')));
  expect(await readOrder()).toEqual(['q1', 'q2', 'q3']);

  // Move #3 (q3) up twice to position #1 via move-up button.
  await body.locator('[data-entry-id="q3"] [data-acp-queue-move-up]').click();
  await expect.poll(readOrder).toEqual(['q1', 'q3', 'q2']);
  await body.locator('[data-entry-id="q3"] [data-acp-queue-move-up]').click();
  await expect.poll(readOrder).toEqual(['q3', 'q1', 'q2']);

  // Move #1 (q3) down once via move-down button.
  await body.locator('[data-entry-id="q3"] [data-acp-queue-move-down]').click();
  await expect.poll(readOrder).toEqual(['q1', 'q3', 'q2']);

  // Drag q2 onto q1 to move it to the head.
  await body.locator('[data-entry-id="q2"] [data-acp-queue-text]').dragTo(body.locator('[data-entry-id="q1"] [data-acp-queue-text]'));
  await expect.poll(readOrder).toEqual(['q2', 'q1', 'q3']);

  expect(pageErrors).toEqual([]);
});

test('R4: the run status stays above one or more queued prompts while its process is open, at 1360px and 720px', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const entry = (id: string) => ({ id, text: `排队的消息 ${id}`, attachments: [], labels: [], immediate: false, editing: false });
  const queue = (count: number) => ({ items: Array.from({ length: count }, (_, index) => entry(`q${index + 1}`)), paused: false, error: '' });
  const command = `npm run verify -- ${'--project=desktop-regression '.repeat(8)}`;
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', directory: 'C:/work', state: 'running', queue: queue(0),
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '执行长任务', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('r1', { title: '读取 package.json', toolKind: 'read', status: 'completed', turnId: 'turn-1' }),
      toolItem('x1', { title: command, toolKind: 'execute', status: 'in_progress', turnId: 'turn-1' }),
    ],
  })] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const status = body.locator('[data-acp-status]');
  const proc = body.locator('[data-acp-process]').first();
  // Running process starts collapsed into 1 quiet summary line by default; click expands it inline.
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await proc.locator('button[aria-expanded]').first().click();
  await expect(proc).toHaveAttribute('data-open', 'true');
  // Without a queue the expanded process already says it.
  await expect(status).toHaveCount(0);
  let seq = 10;

  for (const { width, height, count } of [{ width: 1360, height: 900, count: 1 }, { width: 1360, height: 900, count: 6 }, { width: 720, height: 720, count: 6 }, { width: 720, height: 720, count: 1 }]) {
    await page.setViewportSize({ width, height });
    seq += 1;
    await page.evaluate((next) => (window as any).__acpSessionState('a1', { queue: next.queue, seq: next.seq }), { queue: queue(count), seq });
    await expect(body.locator('[data-acp-queue-item]')).toHaveCount(count);
    await expect(body.locator('[data-acp-process]').first()).toHaveAttribute('data-open', 'true');
    await expect(status).toContainText('正在执行');
    const line = (await status.boundingBox())!;
    const tray = (await body.locator('[data-acp-queue]').boundingBox())!;
    const label = await status.locator('[data-acp-activity]').evaluate((node) => ({ width: node.clientWidth, height: node.getBoundingClientRect().height }));
    expect(label.width).toBeGreaterThan(100);
    expect(line.height).toBeLessThanOrEqual(28);
    expect(line.x).toBeGreaterThanOrEqual(tray.x - 1);
    expect(line.x + line.width).toBeLessThanOrEqual(tray.x + tray.width + 1);
    expect(tray.y - (line.y + line.height)).toBeGreaterThanOrEqual(0);
    expect(tray.y - (line.y + line.height)).toBeLessThanOrEqual(12);
    expect((await body.getByRole('log').boundingBox())!.height).toBeGreaterThanOrEqual(160);
  }

  const processTitle = proc.locator('button[aria-expanded]').first();
  await expect(processTitle).toContainText('工作过程 · 2 步');
  await expect(processTitle).not.toContainText('npm run verify');
  await page.evaluate((next) => (window as any).__acpSessionState('a1', { queue: next, seq: 30 }), queue(0));
  await expect(status).toHaveCount(0);
  await expect(processTitle).toContainText('npm run verify');
});
