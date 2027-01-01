import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';
import { draftCaretSettled } from './loadApp';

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

  // R3: 3-tier permission profile is always exposed in core controls (even in default manual mode).
  const profilePill = page.locator('[data-acp-permission-profile-pill="manual"]');
  await expect(profilePill).toBeVisible();
  await profilePill.click();
  await page.locator('[data-profile-option="auto_yolo"]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.permissionProfileChanges)).toContainEqual(['a1', 'auto_yolo']);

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

test('the usage number shows from 70% on, or when the window size is unknown', async ({ page }) => {
  const usage = (used: number, size: number) => ({ title: null, updatedAt: null, usage: { used, size, cost: null } });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', info: usage(138_000, 200_000), timeline: [agentMessage('m1', '好。')] })] });
  await openWorkbench(page);
  const ring = page.locator('[data-acp-context-ring]');
  const trigger = page.locator('[data-acp-context-trigger]');
  await expect(trigger.locator('svg')).toBeVisible();
  await expect(trigger).toHaveText('');
  await expect(trigger).toHaveAttribute('aria-label', /69%/);
  await trigger.hover();
  await expect(page.locator('[data-acp-context-popover]')).toContainText('69%');

  await page.evaluate((info) => (window as any).__acpSessionState('a1', { seq: 2, info }), usage(140_000, 200_000));
  await expect(trigger).toHaveText('70%');
  await expect(ring).toHaveAttribute('data-level', 'normal');
  await page.evaluate((info) => (window as any).__acpSessionState('a1', { seq: 3, info }), usage(48_200, 0));
  await expect(trigger).toHaveText(/48/);
  await expect(trigger.locator('svg')).toHaveCount(0);
});

test('empty conversation actions preserve an existing draft through cancel, command selection and folders with spaces', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'new-draft', directory: 'C:/sample/repo',
      commands: [{ name: 'review', description: '审查当前改动', inputHint: null }],
    })],
    files: ['work notes/first draft.md', 'docs/task.md'],
  });
  await openWorkbench(page);
  const input = page.locator('[data-acp-input-wrap] textarea');
  const command = page.locator('[data-acp-empty-trigger=slash]');
  const mention = page.locator('[data-acp-empty-trigger=mention]');
  const draft = '检查并修复';
  await input.fill(draft);
  await command.click();
  await expect(page.locator('[data-acp-command=review]')).toBeVisible();
  const send = page.locator('[data-acp-primary] button');
  await expect(send).toBeDisabled();
  // A window close or session restore while a menu is open must keep only what was typed.
  const saved = () => page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    return JSON.parse(localStorage.getItem('cliora:acp-drafts') ?? '{}')['new-draft'];
  });
  expect(await saved()).toBe(draft);
  await expect(input).toBeFocused();
  await input.press('Escape');
  await expect(input).toHaveValue(draft);
  await command.click();
  await page.locator('[data-acp-command=review]').click();
  await expect(input).toHaveValue('/review 检查并修复');
  await expect(send).toBeEnabled();
  await draftCaretSettled(page);
  await input.fill(draft);
  const place = () => input.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(2, 2));
  await place();
  await mention.click();
  const folder = page.locator('[data-mention-path="work notes/"]');
  await folder.click();
  const file = page.locator('[data-mention-path="work notes/first draft.md"]');
  await expect(file).toBeVisible();
  await expect(send).toBeDisabled();
  expect(await saved()).toBe(draft);
  await input.press('Escape');
  await expect(input).toHaveValue(draft);
  await draftCaretSettled(page);
  await place();
  await mention.click();
  await folder.click();
  await file.click();
  await expect(input).toHaveValue('检查 @"work notes/first draft.md" 并修复');
  await expect(send).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
});


test('a history picker opened from an empty conversation rolls back the placeholder and inserts only the preview', async ({ page }) => {
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'a1', directory: 'C:/sample/repo' }),
    snapshot({ id: 'a2', directory: 'C:/sample/repo', info: { title: '同目录参考', updatedAt: null, usage: null },
      timeline: [agentMessage('r1', '先核对文件，再运行测试。')] }),
  ] });
  await openWorkbench(page);
  const input = page.locator('[data-acp-body="a1"] [data-acp-input-wrap] textarea');
  const draft = '前文后文';
  await input.fill(draft);
  const openHistory = async () => {
    await input.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(2, 2));
    await page.locator('[data-acp-empty-trigger=mention]').click();
    // The menu stands on the input, so its head moves once more when the list of files arrives.
    await expect(page.locator('[data-acp-menu] [data-acp-files-empty]')).toBeVisible();
    await page.locator('[data-mention-history]').click();
    await expect(page.locator('[data-reference-picker]')).toBeVisible();
    await expect(input).toHaveValue(draft);
  };
  await openHistory();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-reference-picker]')).toHaveCount(0);
  await expect(input).toHaveValue(draft);
  await openHistory();
  await page.locator('[data-reference-picker] button').filter({ hasText: '同目录参考' }).click();
  const preview = await page.locator('[data-task-handoff] textarea').inputValue();
  expect(preview).not.toBe('');
  await page.getByRole('button', { name: '插入草稿' }).click();
  await expect(input).toHaveValue(`前文 ${preview} 后文`);
  await expect(input).toBeFocused();
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
});
